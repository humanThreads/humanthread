import { describe, expect, it } from "vitest";
import {
  buildRoleTurnPrompt,
  buildSummaryTurnPrompt,
  collectTurnResults,
  runMultiTurnPlan,
  summarizeMultiTurn,
  type MultiTurnResult,
} from "./smart-team-multi-turn";

describe("多轮编排：提示词与结果归集", () => {
  it("角色轮提示词带上该角色任务与上游产出", () => {
    const prompt = buildRoleTurnPrompt({
      roleName: "视觉",
      task: "给出视觉概念与配色",
      objective: "做一份产品发布宣传",
      upstream: [{ roleName: "文案", output: "主标题是「人的判断」" }],
    });
    expect(prompt).toContain("视觉");
    expect(prompt).toContain("给出视觉概念与配色");
    expect(prompt).toContain("主标题是「人的判断」");
  });

  it("角色轮提示词要求只输出自己的结果，不要冒充别人", () => {
    const prompt = buildRoleTurnPrompt({
      roleName: "文案", task: "写主标题", objective: "x", upstream: [],
    });
    expect(prompt).toContain("只输出你作为「文案」这一轮的产出");
  });

  it("汇总轮提示词包含所有角色产出", () => {
    const prompt = buildSummaryTurnPrompt({
      objective: "做一份产品发布宣传",
      results: [
        { roleKey: "copywriter", roleName: "文案", output: "主标题 A", speaker: { kind: "smart_team_role", name: "文案" } },
        { roleKey: "designer", roleName: "视觉", output: "配色 B", speaker: { kind: "smart_team_role", name: "视觉" } },
      ],
      failed: [{ roleKey: "reviewer", roleName: "公关审核", reason: "超时" }],
    });
    expect(prompt).toContain("主标题 A");
    expect(prompt).toContain("配色 B");
    // 失败的角色必须如实说明，不能假装完成。
    expect(prompt).toContain("公关审核");
    expect(prompt).toContain("超时");
  });

  it("归集结果时保留角色身份，供发言人使用", () => {
    const results: MultiTurnResult[] = [
      { roleKey: "copywriter", roleName: "文案", output: "A", speaker: { kind: "smart_team_role", name: "文案" } },
      { roleKey: "designer", roleName: "视觉", output: "B", speaker: { kind: "smart_team_role", name: "视觉" } },
    ];
    expect(collectTurnResults(results)).toHaveLength(2);
    expect(collectTurnResults(results)[0]?.speaker.name).toBe("文案");
  });

  it("空产出不进入归集，避免无内容消息", () => {
    const results: MultiTurnResult[] = [
      { roleKey: "copywriter", roleName: "文案", output: "   ", speaker: { kind: "smart_team_role", name: "文案" } },
    ];
    expect(collectTurnResults(results)).toHaveLength(0);
  });
});

describe("多轮驱动", () => {
  it("按顺序驱动所有轮次并归集角色结果", async () => {
    const turns = [
      { id: "plan", kind: "lead_plan" as const, prompt: "规划" },
      { id: "r1", kind: "role" as const, prompt: "文案轮", roleKey: "copywriter", roleName: "文案" },
      { id: "r2", kind: "role" as const, prompt: "视觉轮", roleKey: "designer", roleName: "视觉" },
      { id: "sum", kind: "lead_summary" as const, prompt: "汇总" },
    ];
    const seen: string[] = [];
    const result = await runMultiTurnPlan({
      turns,
      runTurn: async (turn) => { seen.push(turn.id); return { success: true, output: `${turn.id} 的产出` }; },
    });
    expect(seen).toEqual(["plan", "r1", "r2", "sum"]);
    expect(result.roleResults).toHaveLength(2);
    expect(result.roleResults[0]?.speaker.name).toBe("文案");
    expect(result.failed).toEqual([]);
  });

  it("单轮失败不终止其他轮次，并记录失败原因", async () => {
    const turns = [
      { id: "r1", kind: "role" as const, prompt: "a", roleKey: "a", roleName: "A" },
      { id: "r2", kind: "role" as const, prompt: "b", roleKey: "b", roleName: "B" },
    ];
    const result = await runMultiTurnPlan({
      turns,
      runTurn: async (turn) => turn.id === "r1"
        ? { success: false, output: "上游超时" }
        : { success: true, output: "B 完成" },
    });
    expect(result.roleResults).toHaveLength(1);
    expect(result.roleResults[0]?.roleKey).toBe("b");
    expect(result.failed[0]).toMatchObject({ roleKey: "a", reason: "上游超时" });
  });

  it("runTurn 抛异常时同样不终止", async () => {
    const result = await runMultiTurnPlan({
      turns: [{ id: "r1", kind: "role" as const, prompt: "a", roleKey: "a", roleName: "A" }],
      runTurn: async () => { throw new Error("网络中断"); },
    });
    expect(result.failed[0]?.reason).toBe("网络中断");
  });

  it("轮数超限时截断", async () => {
    const turns = Array.from({ length: 12 }, (_, index) => ({
      id: `r${index}`, kind: "role" as const, prompt: "x", roleKey: `k${index}`, roleName: `R${index}`,
    }));
    const result = await runMultiTurnPlan({ turns, runTurn: async () => ({ success: true, output: "ok" }), maxTurns: 3 });
    expect(result.outcomes).toHaveLength(3);
  });
});

describe("多轮汇总的发言人归属", () => {
  it("负责人轮归为团队负责人，角色轮归为对应员工", () => {
    const planned = [
      { id: "plan", kind: "lead_plan" as const },
      { id: "r1", kind: "role" as const, roleKey: "copywriter", roleName: "文案" },
      { id: "sum", kind: "lead_summary" as const },
    ];
    const outcomes = [
      { turn: planned[0]!, success: true, output: "计划" },
      { turn: planned[1]!, success: true, output: "主标题 A" },
      { turn: planned[2]!, success: true, output: "整合结果" },
    ];
    const report = summarizeMultiTurn(planned, outcomes);
    expect(report.turns[0]?.speaker).toEqual({ kind: "smart_team_lead" });
    expect(report.turns[1]?.speaker).toEqual({ kind: "smart_team_role", name: "文案" });
    expect(report.turns[2]?.speaker).toEqual({ kind: "smart_team_lead" });
  });

  it("失败轮保留失败原因，发言人仍正确", () => {
    const planned = [{ id: "r1", kind: "role" as const, roleKey: "designer", roleName: "视觉" }];
    const report = summarizeMultiTurn(planned, [
      { turn: planned[0]!, success: false, output: "", failureReason: "超时" },
    ]);
    expect(report.turns[0]?.success).toBe(false);
    expect(report.turns[0]?.failureReason).toBe("超时");
    expect(report.turns[0]?.speaker.name).toBe("视觉");
  });
});

describe("失败降级与超时（HT100202）", () => {
  it("负责人规划轮失败时回退单轮整合，不阻塞执行", async () => {
    const turns = [
      { id: "plan", kind: "lead_plan" as const, prompt: "规划" },
      { id: "r1", kind: "role" as const, prompt: "a", roleKey: "a", roleName: "A" },
    ];
    const result = await runMultiTurnPlan({
      turns,
      runTurn: async (turn) => turn.kind === "lead_plan"
        ? { success: false, output: "规划失败" }
        : { success: true, output: "A 完成" },
    });
    // 规划失败不应阻断角色轮，产出仍可用；
    // 负责人轮的失败不计入角色失败列表（避免误报某员工未完成）。
    expect(result.roleResults).toHaveLength(1);
    expect(result.failed).toEqual([]);
    expect(result.outcomes.find((item) => item.spec.id === "plan")?.success).toBe(false);
  });

  it("汇总轮失败时各角色产出仍完整保留，可合并写回", async () => {
    const turns = [
      { id: "r1", kind: "role" as const, prompt: "a", roleKey: "a", roleName: "A" },
      { id: "sum", kind: "lead_summary" as const, prompt: "汇总" },
    ];
    const result = await runMultiTurnPlan({
      turns,
      runTurn: async (turn) => turn.kind === "lead_summary"
        ? { success: false, output: "" }
        : { success: true, output: "A 的产出" },
    });
    expect(result.roleResults).toHaveLength(1);
    expect(result.roleResults[0]?.output).toBe("A 的产出");
  });

  it("全部轮次失败时不抛错，返回空结果供上层兜底", async () => {
    const result = await runMultiTurnPlan({
      turns: [{ id: "r1", kind: "role" as const, prompt: "a", roleKey: "a", roleName: "A" }],
      runTurn: async () => ({ success: false, output: "" }),
    });
    expect(result.roleResults).toEqual([]);
    expect(result.failed).toHaveLength(1);
  });

  it("单轮超时（runTurn 抛超时错误）被记为失败，不终止后续轮次", async () => {
    const turns = [
      { id: "r1", kind: "role" as const, prompt: "a", roleKey: "a", roleName: "A" },
      { id: "r2", kind: "role" as const, prompt: "b", roleKey: "b", roleName: "B" },
    ];
    const result = await runMultiTurnPlan({
      turns,
      runTurn: async (turn) => {
        if (turn.id === "r1") throw new Error("turn timeout after 30000ms");
        return { success: true, output: "B 完成" };
      },
    });
    expect(result.failed[0]).toMatchObject({ roleKey: "a", reason: "turn timeout after 30000ms" });
    expect(result.roleResults[0]?.roleKey).toBe("b");
  });
});

describe("超时保护", () => {
  it("单轮超时记为失败并继续后续轮次", async () => {
    const turns = [
      { id: "r1", kind: "role" as const, prompt: "a", roleKey: "a", roleName: "A" },
      { id: "r2", kind: "role" as const, prompt: "b", roleKey: "b", roleName: "B" },
    ];
    const result = await runMultiTurnPlan({
      turns,
      turnTimeoutMs: 50,
      runTurn: async (turn) => {
        if (turn.id === "r1") return new Promise((resolve) => setTimeout(() => resolve({ success: true, output: "太慢" }), 500));
        return { success: true, output: "B 完成" };
      },
    });
    expect(result.failed[0]?.roleKey).toBe("a");
    expect(result.failed[0]?.reason).toContain("turn timeout");
    expect(result.roleResults[0]?.roleKey).toBe("b");
  });

  it("整体超时后停止剩余轮次，已产出结果保留", async () => {
    const turns = Array.from({ length: 5 }, (_, index) => ({
      id: `r${index}`, kind: "role" as const, prompt: "x", roleKey: `k${index}`, roleName: `R${index}`,
    }));
    const result = await runMultiTurnPlan({
      turns,
      totalTimeoutMs: 60,
      turnTimeoutMs: 30,
      runTurn: async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
        return { success: true, output: "ok" };
      },
    });
    // 整体超时后剩余轮次不再真正执行，但仍记录占位（不丢轮次），
    // 便于上层如实说明哪些没跑。
    const timedOut = result.outcomes.filter((item) => item.failureReason?.includes("超时"));
    expect(timedOut.length).toBeGreaterThan(0);
    expect(result.outcomes.length).toBe(5);
    // 真正跑出结果的轮次数量必须少于总数。
    expect(result.roleResults.length).toBeLessThan(5);
  });
});
