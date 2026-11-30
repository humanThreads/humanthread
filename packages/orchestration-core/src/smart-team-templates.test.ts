import { describe, expect, it } from "vitest";
import { validateSmartTeamDefinition, type SmartTeamDefinition } from "./smart-team-definition";
import { createSmartTeamTemplateDraft, listSmartTeamTemplates } from "./smart-team-templates";

const catalogs = [
  ["saas", "研发", "SaaS 研发团队", 6, 12, 3, "test-report"],
  ["ecommerce", "电商", "电商运营团队", 7, 14, 2, "campaign-retrospective"],
  ["content", "内容", "内容营销团队", 6, 10, 2, "distribution-plan"],
  ["analytics", "数据", "数据分析团队", 5, 9, 2, "analysis-report"],
  ["support", "客服", "客户成功团队", 5, 8, 1, "case-resolution"],
  ["legal", "法务", "法务合规团队", 4, 8, 2, "risk-memo"],
  ["finance", "财务", "财务分析团队", 3, 7, 2, "finance-report"],
  ["recruiting", "人力", "招聘协作团队", 4, 7, 2, "screen-notes"],
  ["success", "客户成功", "客户成功运营团队", 4, 8, 2, "qbr-deck"],
  ["brand", "品牌", "品牌公关团队", 5, 9, 2, "press-copy"],
  ["education", "教育", "课程设计团队", 4, 7, 2, "lesson-content"],
  ["manufacturing", "制造", "制造工艺团队", 6, 11, 3, "change-package"],
] as const;
const emptyPolicy = { eligibleHumanIds: new Set<string>(), readyExecutorIds: new Set<string>() };

function draft(templateId: string): SmartTeamDefinition {
  const definition = createSmartTeamTemplateDraft(templateId);
  if (!definition) throw new Error(`缺少模板 ${templateId}`);
  return definition;
}

describe("智能团队行业模板", () => {
  it("索引包括十二个行业，摘要只包含静态资料和实际结构计数", () => {
    const list = listSmartTeamTemplates();
    expect(list.map(({ id, category, name, roleCount, stepCount, gateCount }) => [id, category, name, roleCount, stepCount, gateCount]))
      .toEqual(catalogs.map((entry) => entry.slice(0, 6)));
    for (const summary of list) {
      const definition = draft(summary.id);
      expect(Object.keys(summary).sort()).toEqual([
        "category", "description", "flow", "gateCount", "id", "name", "roleCount", "roleNames", "stepCount",
      ]);
      expect(summary.roleNames).toEqual(definition.roles.map((role) => role.name));
      expect(summary.roleCount).toBe(definition.roles.length);
      expect(summary.stepCount).toBe(definition.steps.length);
      expect(summary.gateCount).toBe(definition.steps.filter((step) => step.kind === "gate").length);
      expect(summary.description.trim()).not.toBe("");
      expect(summary.flow).toContain("→");
    }
  });

  it.each(catalogs)("%s 模板没有成员，绑定合格执行者后结构可通过发布校验", (id, _category, name, _roles, _steps, _gates, finalEvidence) => {
    const definition = draft(id);
    expect(definition.name).toBe(name);
    expect(definition.roles.every((role) => role.memberIds.length === 0)).toBe(true);
    const draftIssues = validateSmartTeamDefinition(definition, emptyPolicy);
    expect(draftIssues.some((issue) => issue.code === "missing_approver")).toBe(true);
    expect(draftIssues.every((issue) => ["missing_approver", "missing_human_assignee", "executor_not_configured"].includes(issue.code))).toBe(true);
    const finalGates = definition.steps.filter((step) => step.finalAcceptance);
    expect(finalGates).toHaveLength(1);
    expect(finalGates[0]).toMatchObject({ kind: "gate", inputs: expect.arrayContaining([finalEvidence]) });

    const eligibleHumanIds = new Set<string>();
    const readyExecutorIds = new Set<string>();
    for (const role of definition.roles) {
      const memberId = `test-${role.key}`;
      role.memberIds.push(memberId);
      (role.kind === "human" ? eligibleHumanIds : readyExecutorIds).add(memberId);
    }
    expect(validateSmartTeamDefinition(definition, { eligibleHumanIds, readyExecutorIds })).toEqual([]);
  });

  it("研发 C1/C2 同角色并行，测试集成收齐三类成果后才测试与独立评审", () => {
    const definition = draft("saas");
    const steps = new Map(definition.steps.map((step) => [step.key, step]));
    expect([...steps.keys()]).toEqual([
      "clarify", "prd", "approve-prd", "design", "approve-design", "dev-c1", "dev-c2",
      "test-integration", "automated-test", "independent-review", "acceptance", "release-handoff",
    ]);
    expect(steps.get("approve-prd")).toMatchObject({ kind: "gate", dependsOn: ["prd"], inputs: ["prd", "acceptance-checklist"] });
    expect(steps.get("dev-c1")).toMatchObject({ roleKey: "developer", dependsOn: ["approve-design"], outputs: ["retry-change", "monitoring-evidence"] });
    expect(steps.get("dev-c2")).toMatchObject({ roleKey: "developer", dependsOn: ["approve-design"], outputs: ["fallback-change"] });
    expect(steps.get("test-integration")).toMatchObject({ kind: "platform", dependsOn: ["dev-c1", "dev-c2"], inputs: ["retry-change", "monitoring-evidence", "fallback-change"] });
    expect(steps.get("automated-test")).toMatchObject({ dependsOn: ["test-integration"] });
    expect(steps.get("independent-review")).toMatchObject({ dependsOn: ["automated-test"], inputs: expect.arrayContaining(["test-report"]) });
    expect(steps.get("acceptance")).toMatchObject({ finalAcceptance: true, dependsOn: ["independent-review"], inputs: expect.arrayContaining(["monitoring-evidence", "test-report", "independent-review-verdict"]) });
    expect(steps.get("release-handoff")).toMatchObject({ kind: "handoff", dependsOn: ["acceptance"], inputs: [], outputs: [] });
  });

  it("每次取得可编辑的独立草稿，并拒绝不存在的模板 ID", () => {
    const first = draft("saas");
    const pristine = draft("saas");
    first.name = "我的研发团队";
    first.roles[0]!.name = "改名";
    first.roles[0]!.memberIds.push("member");
    first.steps[1]!.dependsOn.push("extra");
    first.steps[1]!.inputs.length = 0;
    first.steps[1]!.outputs.push("extra-evidence");
    expect(draft("saas")).toEqual(pristine);
    expect(listSmartTeamTemplates()[0]?.name).toBe("SaaS 研发团队");
    expect(createSmartTeamTemplateDraft("missing")).toBeUndefined();
    expect(createSmartTeamTemplateDraft("__proto__")).toBeUndefined();
  });
});
