import { describe, expect, it } from "vitest";
import { shouldTriggerSmartTeam } from "./smart-team-chat-trigger";

describe("会话消息触发智能团队", () => {
  it("提及智能员工时触发", () => {
    expect(shouldTriggerSmartTeam({ agents: [{ id: "a1", name: "文案智能体" }] })).toBe(true);
  });

  it("提及任务时触发", () => {
    expect(shouldTriggerSmartTeam({ tasks: [{ id: "t1", shortId: "HT100043", name: "任务" }] })).toBe(true);
  });

  it("只提及知识库不触发（只是取上下文，不需要执行）", () => {
    expect(shouldTriggerSmartTeam({ knowledge: [{ id: "d1", name: "品牌规范" }] })).toBe(false);
  });

  it("没有提及不触发", () => {
    expect(shouldTriggerSmartTeam(undefined)).toBe(false);
    expect(shouldTriggerSmartTeam({})).toBe(false);
  });
});

describe("会话承接语义", () => {
  it("显式 @ 角色或任务时一定进入承接判断", () => {
    expect(shouldTriggerSmartTeam({ agents: [{ id: "a1", name: "文案" }] })).toBe(true);
    expect(shouldTriggerSmartTeam({ tasks: [{ id: "t1", shortId: "HT1", name: "任务" }] })).toBe(true);
  });

  it("纯知识库提及不算显式指派（交给负责人兜底）", () => {
    expect(shouldTriggerSmartTeam({ knowledge: [{ id: "d1", name: "规范" }] })).toBe(false);
  });
});

describe("会话默认承接（目标 3）", () => {
  it("没有 @ 任何对象时，团队配了负责人也应承接", async () => {
    // 这是目标 3 的核心：会话消息默认由负责人承接。
    const { resolveTriggerDecision } = await import("./smart-team-chat-trigger");
    expect(resolveTriggerDecision({ mentions: undefined, hasLeadAgent: true }))
      .toBe("lead");
  });

  it("没有 @ 且团队没负责人时不承接（保持原行为）", async () => {
    const { resolveTriggerDecision } = await import("./smart-team-chat-trigger");
    expect(resolveTriggerDecision({ mentions: undefined, hasLeadAgent: false }))
      .toBe("none");
  });

  it("@ 了智能员工或任务时一定承接", async () => {
    const { resolveTriggerDecision } = await import("./smart-team-chat-trigger");
    expect(resolveTriggerDecision({ mentions: { agents: [{ id: "a1", name: "文案" }] }, hasLeadAgent: false }))
      .toBe("explicit");
    expect(resolveTriggerDecision({ mentions: { tasks: [{ id: "t1", name: "任务" }] }, hasLeadAgent: false }))
      .toBe("explicit");
  });

  it("纯知识库提及且无负责人时不承接", async () => {
    const { resolveTriggerDecision } = await import("./smart-team-chat-trigger");
    expect(resolveTriggerDecision({ mentions: { knowledge: [{ id: "d1", name: "规范" }] }, hasLeadAgent: false }))
      .toBe("none");
  });
});

describe("群会话承接（前端实际走的路径）", () => {
  it("群会话路由必须能解析出任务才能触发——这是会话工作台的真实接口", async () => {
    const src = await import("node:fs/promises").then((fs) => fs.readFile(
      new URL("../../app/api/conversations/[conversationId]/chat/route.ts", import.meta.url), "utf8"));
    // 前端会话工作台发消息走这个路由，缺了承接就等于「发消息没人回」。
    expect(src).toContain("triggerSmartTeamFromChat");
    expect(src).toContain("resolveConversationTask");
  });

  it("任务聊天路由同样保留承接", async () => {
    const src = await import("node:fs/promises").then((fs) => fs.readFile(
      new URL("../../app/api/tasks/[taskId]/chat/route.ts", import.meta.url), "utf8"));
    expect(src).toContain("triggerSmartTeamFromChat");
  });
});

describe("群会话任务解析的摘要域", () => {
  it("必须用 chatDigest 匹配 taskDigests，不能用智能团队摘要域", async () => {
    const { chatDigest } = await import("@humanthread/db");
    // 真实群会话里存的 taskDigests 来自 chatDigest("task", id)。
    const taskId = "task:space:company:company_20260525154213_2dc7ba4b:smart-team-worker-smoke-test-20261125";
    const stored = "2508aa6bd69346db444bf6d47fb50dde";
    expect(chatDigest("task", taskId)).toBe(stored);
    // 智能团队摘要域算出来不同，混用会导致永远解析不到任务。
    const { smartTeamIdentityDigest } = await import("@humanthread/db");
    expect(smartTeamIdentityDigest("task", taskId)).not.toBe(stored);
  });
});
