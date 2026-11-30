import { describe, expect, it } from "vitest";
import { buildSmartTeamResultMessages } from "./smart-team-result-message";

describe("智能团队结果写回会话", () => {
  it("把模型真实输出作为结果消息，而不是角色模板空话", () => {
    const messages = buildSmartTeamResultMessages({
      succeeded: true,
      output: "这个任务现在进行到验收阶段，产物已写入 result.md。",
    });
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("这个任务现在进行到验收阶段");
    // 绝不能再出现硬编码的角色模板空话。
    expect(messages[0]).not.toContain("等待负责人汇总");
    expect(messages.join("")).not.toContain("品牌策划：");
  });

  it("多角色整合结果原样保留，不按固定角色名拆分", () => {
    const output = "**文案**：主标题是 A。\n**视觉**：主色是深墨蓝。";
    const messages = buildSmartTeamResultMessages({ succeeded: true, output });
    expect(messages[0]).toContain("主标题是 A");
    expect(messages[0]).toContain("深墨蓝");
  });

  it("没有真实输出时给出明确的缺失说明，不伪造内容", () => {
    const messages = buildSmartTeamResultMessages({ succeeded: true, output: "" });
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("未回传可读结果");
  });

  it("失败时说明失败，不写成功文案", () => {
    const messages = buildSmartTeamResultMessages({ succeeded: false, output: "" });
    expect(messages[0]).toContain("失败");
    expect(messages[0]).not.toContain("待验收");
  });
});

describe("多轮结果分条写回", () => {
  it("负责人轮与角色轮分别成条，发言人各不同", async () => {
    const { buildMultiTurnResultMessages } = await import("./smart-team-result-message");
    const messages = buildMultiTurnResultMessages({
      succeeded: true,
      turns: [
        { id: "plan", kind: "lead_plan", success: true, output: "计划：文案与视觉参与", speaker: { kind: "smart_team_lead" } },
        { id: "r1", kind: "role", success: true, output: "主标题 A", roleName: "文案", speaker: { kind: "smart_team_role", name: "文案" } },
        { id: "sum", kind: "lead_summary", success: true, output: "整合结果", speaker: { kind: "smart_team_lead" } },
      ],
    });
    expect(messages).toHaveLength(3);
    expect(messages[0]?.speaker.kind).toBe("smart_team_lead");
    expect(messages[1]?.speaker.name).toBe("文案");
    expect(messages[2]?.speaker.kind).toBe("smart_team_lead");
    // 不再全部归为「智能团队」。
    expect(messages.map((message) => message.speaker.kind)).not.toEqual(["smart_team", "smart_team", "smart_team"]);
  });

  it("失败轮写失败但保留发言人，不伪装成成功", async () => {
    const { buildMultiTurnResultMessages } = await import("./smart-team-result-message");
    const messages = buildMultiTurnResultMessages({
      succeeded: true,
      turns: [
        { id: "r1", kind: "role", success: false, output: "", roleName: "视觉", speaker: { kind: "smart_team_role", name: "视觉" }, failureReason: "超时" },
      ],
    });
    expect(messages).toHaveLength(1);
    expect(messages[0]?.body).toContain("未能完成");
    expect(messages[0]?.body).toContain("超时");
    expect(messages[0]?.speaker.name).toBe("视觉");
  });

  it("成功轮但空产出时不写回；全部为空则给一条说明", async () => {
    const { buildMultiTurnResultMessages } = await import("./smart-team-result-message");
    const messages = buildMultiTurnResultMessages({
      succeeded: true,
      turns: [{ id: "r1", kind: "role", success: true, output: "   ", speaker: { kind: "smart_team_role", name: "文案" } }],
    });
    // 不写空内容，但必须有兜底说明，不让用户看到空白。
    expect(messages).toHaveLength(1);
    expect(messages[0]?.body).toContain("未回传可读结果");
  });
});
