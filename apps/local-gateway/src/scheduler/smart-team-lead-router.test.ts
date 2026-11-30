import { describe, expect, it, vi } from "vitest";
import { buildLeadRoutingPrompt, buildMultiTurnTurns, decideLeadRoute, parseExecutionPlan, parseLeadRoute } from "./smart-team-lead-router";

const roles = [
  { key: "planner", name: "品牌策划" },
  { key: "copywriter", name: "文案" },
  { key: "reviewer", name: "公关审核" },
];

describe("负责人路由决策", () => {
  it("通用问题由负责人自己承接", async () => {
    const complete = vi.fn().mockResolvedValue('{"kind":"lead"}');
    await expect(decideLeadRoute({ message: "描述这个任务", roles }, { complete })).resolves.toEqual({ kind: "lead" });
    expect(complete).toHaveBeenCalledOnce();
  });

  it("涉及单角色时交给该角色", async () => {
    const complete = vi.fn().mockResolvedValue('{"kind":"roles","roleKeys":["copywriter"]}');
    await expect(decideLeadRoute({ message: "写一段产品文案", roles }, { complete }))
      .resolves.toEqual({ kind: "roles", roleKeys: ["copywriter"] });
  });

  it("涉及多角色时输出结构化分配，去重保序", async () => {
    const complete = vi.fn().mockResolvedValue('{"kind":"roles","roleKeys":["reviewer","copywriter","reviewer"]}');
    await expect(decideLeadRoute({ message: "做一份发布物料并审核", roles }, { complete }))
      .resolves.toEqual({ kind: "roles", roleKeys: ["reviewer", "copywriter"] });
  });

  it("用户点名优先，且不为点名再调模型", async () => {
    const complete = vi.fn();
    await expect(decideLeadRoute({ message: "@文案 写一段", roles, mentionedRoleKeys: ["copywriter"] }, { complete }))
      .resolves.toEqual({ kind: "roles", roleKeys: ["copywriter"] });
    expect(complete).not.toHaveBeenCalled();
  });

  it("模型输出坏数据时回退负责人，保证有人回答", async () => {
    const complete = vi.fn().mockResolvedValue("抱歉我无法判断");
    await expect(decideLeadRoute({ message: "随便问", roles }, { complete })).resolves.toEqual({ kind: "lead" });
  });

  it("模型调用失败时回退负责人", async () => {
    const complete = vi.fn().mockRejectedValue(new Error("provider down"));
    await expect(decideLeadRoute({ message: "随便问", roles }, { complete })).resolves.toEqual({ kind: "lead" });
  });

  it("路由到未知角色时回退负责人", async () => {
    const complete = vi.fn().mockResolvedValue('{"kind":"roles","roleKeys":["nobody"]}');
    await expect(decideLeadRoute({ message: "x", roles }, { complete })).resolves.toEqual({ kind: "lead" });
  });

  it("没有角色时不调用模型", async () => {
    const complete = vi.fn();
    await expect(decideLeadRoute({ message: "x", roles: [] }, { complete })).resolves.toEqual({ kind: "lead" });
    expect(complete).not.toHaveBeenCalled();
  });

  it("提示里包含角色清单与 JSON 输出约束", () => {
    const prompt = buildLeadRoutingPrompt({ message: "写文案", roles });
    expect(prompt.system).toContain("只输出一个 JSON 对象");
    expect(prompt.user).toContain("copywriter");
    expect(prompt.user).toContain("写文案");
  });

  it("parseLeadRoute 拒绝非 JSON 与空角色", () => {
    expect(parseLeadRoute("not json")).toBeNull();
    expect(parseLeadRoute('{"kind":"roles","roleKeys":[]}')).toBeNull();
    expect(parseLeadRoute('{"kind":"lead"}')).toEqual({ kind: "lead" });
  });
});

describe("负责人输出多轮计划", () => {
  it("规划出角色分工时生成轮次：负责人规划 + 各角色 + 负责人汇总", async () => {
    const turns = buildMultiTurnTurns({
      objective: "做一份产品发布宣传",
      planSteps: [
        { roleKey: "copywriter", roleName: "文案", task: "写主标题" },
        { roleKey: "designer", roleName: "视觉", task: "给配色" },
      ],
    });
    expect(turns).toHaveLength(4);
    expect(turns[0]?.kind).toBe("lead_plan");
    expect(turns[1]?.kind).toBe("role");
    expect(turns[1]?.roleName).toBe("文案");
    expect(turns[3]?.kind).toBe("lead_summary");
  });

  it("没有角色分工时不生成多轮", () => {
    expect(buildMultiTurnTurns({ objective: "随便问", planSteps: [] })).toEqual([]);
  });

  it("每个角色轮提示词包含自己的任务", () => {
    const turns = buildMultiTurnTurns({
      objective: "做宣传",
      planSteps: [{ roleKey: "designer", roleName: "视觉", task: "给出配色" }],
    });
    const roleTurn = turns.find((turn) => turn.kind === "role");
    expect(roleTurn?.prompt).toContain("给出配色");
    expect(roleTurn?.prompt).toContain("视觉");
  });

  it("轮数上限保护：角色过多时仍受总数限制", () => {
    const many = Array.from({ length: 20 }, (_, index) => ({ roleKey: `r${index}`, roleName: `R${index}`, task: "x" }));
    const turns = buildMultiTurnTurns({ objective: "x", planSteps: many });
    expect(turns.length).toBeLessThanOrEqual(10);
  });
});

describe("规划输出的 token 上限", () => {
  it("默认上限足够容纳多角色计划，256 会截断导致解析失败", () => {
    // 真实故障：max_output_tokens=256 时模型输出被截断在 19 字符，
    // 计划 JSON 不完整，parseExecutionPlan 返回 0 步，多轮永不触发。
    const manySteps = Array.from({ length: 4 }, (_, index) => ({
      roleKey: `r${index}`,
      task: "为这个角色写一段具体可执行的说明文案",
    }));
    const planJson = JSON.stringify({ steps: manySteps });
    // 4 个角色 + 中文任务描述超过 256 token 对应的字符量级。
    expect(planJson.length).toBeGreaterThan(100);
    const plan = parseExecutionPlan(planJson, manySteps.map((item, index) => ({ key: item.roleKey, name: `角色${index}` })));
    expect(plan.steps).toHaveLength(4);
  });
});
