import { describe, expect, it } from "vitest";
import {
  publishSmartTeamDefinition,
  resolveRoleModel,
  validateSmartTeamDefinition,
  type SmartTeamDefinition,
  type SmartTeamPublishPolicy,
} from "./smart-team-definition";

const policy = (): SmartTeamPublishPolicy => ({ eligibleHumanIds: new Set(["u1"]), readyExecutorIds: new Set(["e1"]) });
const definition = (): SmartTeamDefinition => ({
  name: "研发团队",
  roles: [{ key: "developer", name: "开发", kind: "agent", memberIds: ["e1"] },
    { key: "owner", name: "负责人", kind: "human", memberIds: ["u1"] }],
  steps: [
    { key: "spec", name: "需求", kind: "agent", roleKey: "developer", dependsOn: [], inputs: [], outputs: ["spec"] },
    { key: "approve", name: "确认需求", kind: "gate", roleKey: "owner", dependsOn: ["spec"], inputs: ["spec"], outputs: ["approved-spec"] },
    { key: "left", name: "并行一", kind: "agent", roleKey: "developer", dependsOn: ["approve"], inputs: ["approved-spec"], outputs: ["left"] },
    { key: "right", name: "并行二", kind: "agent", roleKey: "developer", dependsOn: ["approve"], inputs: ["approved-spec"], outputs: ["right"] },
    { key: "test", name: "测试集成", kind: "platform", dependsOn: ["left", "right"], inputs: ["left", "right"], outputs: ["report"] },
    { key: "accept", name: "验收", kind: "gate", roleKey: "owner", finalAcceptance: true, dependsOn: ["test"], inputs: ["report"], outputs: [] },
    { key: "handoff", name: "发布交接", kind: "handoff", dependsOn: ["accept"], inputs: [], outputs: [] },
  ],
});

describe("智能团队定义发布校验", () => {
  it("接受两条分支均是汇合前置的合法草稿", () => {
    expect(validateSmartTeamDefinition(definition(), policy())).toEqual([]);
  });

  it("拒绝缺失、重复依赖、环与任务不连通的草稿", () => {
    const draft = definition();
    draft.steps[0].dependsOn = ["missing", "approve", "approve"];
    draft.steps.push({ key: "isolated", name: "孤立", kind: "platform", dependsOn: [], inputs: [], outputs: [] });
    expect(validateSmartTeamDefinition(draft, policy())).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "unknown_dependency", stepKey: "spec" }),
      expect.objectContaining({ code: "duplicate_dependency", stepKey: "spec" }),
      expect.objectContaining({ code: "cycle" }),
      expect.objectContaining({ code: "disconnected" }),
    ]));
  });

  it("拒绝从非前序、另一个分支或自身拿证据，不把同名产物误判为前置齐全", () => {
    const draft = definition();
    draft.steps.find((step) => step.key === "test")!.dependsOn = ["left"];
    draft.steps.find((step) => step.key === "approve")!.inputs = ["approved-spec"];
    expect(validateSmartTeamDefinition(draft, policy())).toEqual(expect.arrayContaining([
      { code: "missing_input", stepKey: "approve", value: "approved-spec" },
      { code: "missing_input", stepKey: "test", value: "right" },
    ]));
  });

  it("拒绝把 Agent 用作人审，且拒绝已撤权审批人或不就绪执行器", () => {
    const draft = definition();
    draft.steps[1].roleKey = "developer";
    expect(validateSmartTeamDefinition(draft, { eligibleHumanIds: new Set(), readyExecutorIds: new Set() })).toEqual(expect.arrayContaining([
      { code: "wrong_role_kind", stepKey: "approve", roleKey: "developer" },
      { code: "missing_approver", stepKey: "accept", roleKey: "owner" },
      { code: "executor_not_configured", stepKey: "spec", roleKey: "developer" },
    ]));
  });

  it("拒绝无强制人验收的终点与相同角色或工序标识", () => {
    const draft = definition();
    draft.steps = draft.steps.filter((step) => step.key !== "accept");
    draft.roles.push({ ...draft.roles[0] });
    draft.steps.push({ ...draft.steps[2] });
    expect(validateSmartTeamDefinition(draft, policy())).toEqual(expect.arrayContaining([
      { code: "duplicate_role", roleKey: "developer" },
      { code: "duplicate_step", stepKey: "left" },
      expect.objectContaining({ code: "missing_final_acceptance" }),
    ]));
  });

  it("有验收节点也不能绕过验收或在交接后执行工序", () => {
    const draft = definition();
    draft.steps.find((step) => step.key === "handoff")!.dependsOn = ["test"];
    draft.steps.push({ key: "bypass", name: "旁路", kind: "platform", dependsOn: ["handoff"], inputs: [], outputs: [] });
    expect(validateSmartTeamDefinition(draft, policy())).toEqual(expect.arrayContaining([
      { code: "invalid_handoff", stepKey: "handoff" },
      { code: "bypasses_final_acceptance", stepKey: "bypass" },
    ]));
  });

  it("发布基于修订号，保持分离快照；无权、过期或非法定义不发布", () => {
    const draft = definition();
    const input = { definition: draft, revision: 4, expectedRevision: 4, lastPublishedVersion: 2,
      mayManageProject: true, policy: policy() };
    expect(publishSmartTeamDefinition({ ...input, mayManageProject: false })).toEqual({ ok: false, code: "forbidden" });
    expect(publishSmartTeamDefinition({ ...input, expectedRevision: 3 })).toEqual({ ok: false, code: "stale_revision" });
    const published = publishSmartTeamDefinition(input);
    expect(published).toMatchObject({ ok: true, version: 3, sourceRevision: 4 });
    expect(Object.isFrozen(published)).toBe(true);
    if (!published.ok) throw Error("合法定义应可发布");
    draft.name = "改草稿";
    draft.roles[0].memberIds.push("later");
    draft.steps[0].outputs.length = 0;
    expect(published.definition.name).toBe("研发团队");
    expect(published.definition.roles[0].memberIds).toEqual(["e1"]);
    expect(published.definition.steps[0].outputs).toEqual(["spec"]);
    expect(Object.isFrozen(published.definition.steps[0].outputs)).toBe(true);
    expect(publishSmartTeamDefinition(input)).toMatchObject({ ok: false, code: "invalid_definition" });
  });
});

describe("智能团队角色级模型优先级", () => {
  const baseDefinition = (): SmartTeamDefinition => ({
    name: "测试团队",
    roles: [
      { key: "writer", name: "文案", kind: "agent", memberIds: ["e1"] },
      { key: "reviewer", name: "评审", kind: "human", memberIds: ["u1"] },
    ],
    steps: [
      { key: "draft", name: "起草", kind: "agent", roleKey: "writer", dependsOn: [], inputs: [], outputs: ["doc"] },
      { key: "accept", name: "验收", kind: "human", roleKey: "reviewer", finalAcceptance: true, dependsOn: ["draft"], inputs: ["doc"], outputs: [] },
    ],
  });

  it("角色可声明多个模型，顺序即优先级", () => {
    const definition = baseDefinition();
    definition.roles[0]!.modelRefs = ["deepseek-v4.1-flash", "gpt-5.2-codex"];
    // 模型引用本身不应引入任何新的校验问题。
    expect(validateSmartTeamDefinition(definition, policy())
      .filter((issue) => issue.code !== "missing_final_acceptance")).toEqual([]);
  });

  it("拒绝重复模型引用", () => {
    const definition = baseDefinition();
    definition.roles[0]!.modelRefs = ["same-model", "same-model"];
    const issues = validateSmartTeamDefinition(definition, policy());
    expect(issues.some((issue) => issue.code === "duplicate_model_ref")).toBe(true);
  });

  it("人工作业角色不得声明模型", () => {
    const definition = baseDefinition();
    definition.roles[1]!.modelRefs = ["deepseek-v4.1-flash"];
    const issues = validateSmartTeamDefinition(definition, policy());
    expect(issues.some((issue) => issue.code === "invalid_model_ref")).toBe(true);
  });

  it("按优先级解析首个可用模型", () => {
    expect(resolveRoleModel(["a", "b", "c"], new Set(["b", "c"]))).toBe("b");
    expect(resolveRoleModel(["a"], new Set())).toBeNull();
    expect(resolveRoleModel(undefined, new Set(["a"]))).toBeNull();
  });
});

describe("团队负责人（主会话）", () => {
  const policy = { eligibleHumanIds: new Set(["h1"]), readyExecutorIds: new Set(["a1", "a2"]) };
  const base = {
    name: "团队",
    roles: [
      { key: "writer", name: "文案", kind: "agent" as const, memberIds: ["a1"] },
      { key: "owner", name: "负责人", kind: "human" as const, memberIds: ["h1"] },
    ],
    steps: [{ key: "s1", name: "工序", kind: "agent" as const, roleKey: "writer", dependsOn: [], inputs: [], outputs: [] }],
  };

  it("可以指定团队级负责人 Agent，且与角色列表分离", () => {
    const issues = validateSmartTeamDefinition({ ...base, leadAgentId: "a2" }, policy);
    expect(issues.filter((issue) => issue.code === "invalid_lead_agent")).toHaveLength(0);
  });

  it("负责人必须是已就绪的智能体", () => {
    const issues = validateSmartTeamDefinition({ ...base, leadAgentId: "not-ready" }, policy);
    expect(issues.some((issue) => issue.code === "invalid_lead_agent")).toBe(true);
  });

  it("负责人不能是人类成员", () => {
    const issues = validateSmartTeamDefinition({ ...base, leadAgentId: "h1" }, policy);
    expect(issues.some((issue) => issue.code === "invalid_lead_agent")).toBe(true);
  });

  it("不配置负责人是允许的（老团队兼容）", () => {
    const issues = validateSmartTeamDefinition(base, policy);
    expect(issues.filter((issue) => issue.code === "invalid_lead_agent")).toHaveLength(0);
  });
});
