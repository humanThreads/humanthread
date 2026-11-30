import { describe, expect, it } from "vitest";
import { parseExecutionPlan, MAX_PLAN_STEPS } from "./smart-team-execution-plan";

const roles = [
  { key: "copywriter", name: "文案" },
  { key: "designer", name: "视觉" },
  { key: "reviewer", name: "公关审核" },
];

describe("负责人执行计划解析", () => {
  it("解析正常的角色分工计划", () => {
    const plan = parseExecutionPlan(
      '{"steps":[{"roleKey":"copywriter","task":"写主标题"},{"roleKey":"designer","task":"给配色"}]}',
      roles,
    );
    expect(plan.steps).toHaveLength(2);
    expect(plan.steps[0]).toEqual({ roleKey: "copywriter", roleName: "文案", task: "写主标题" });
  });

  it("坏 JSON 时返回空计划，不抛错", () => {
    expect(parseExecutionPlan("不是 JSON", roles).steps).toEqual([]);
  });

  it("未知角色被丢弃", () => {
    const plan = parseExecutionPlan('{"steps":[{"roleKey":"nobody","task":"x"},{"roleKey":"designer","task":"y"}]}', roles);
    expect(plan.steps).toHaveLength(1);
    expect(plan.steps[0]?.roleKey).toBe("designer");
  });

  it("空任务被丢弃", () => {
    const plan = parseExecutionPlan('{"steps":[{"roleKey":"designer","task":"   "}]}', roles);
    expect(plan.steps).toEqual([]);
  });

  it("同一角色重复出现时合并去重，保留第一条", () => {
    const plan = parseExecutionPlan(
      '{"steps":[{"roleKey":"designer","task":"第一"},{"roleKey":"designer","task":"第二"}]}',
      roles,
    );
    expect(plan.steps).toHaveLength(1);
    expect(plan.steps[0]?.task).toBe("第一");
  });

  it("超过角色轮数上限时截断，防止无限循环", () => {
    const many = Array.from({ length: MAX_PLAN_STEPS + 5 }, (_, index) => ({ roleKey: "designer", task: `t${index}` }));
    // 同角色会去重，这里改用不同 key 的伪造角色验证截断。
    const wideRoles = many.map((_, index) => ({ key: `r${index}`, name: `角色${index}` }));
    const steps = many.map((item, index) => ({ roleKey: `r${index}`, task: item.task }));
    const plan = parseExecutionPlan(JSON.stringify({ steps }), wideRoles);
    expect(plan.steps).toHaveLength(MAX_PLAN_STEPS);
  });

  it("没有 steps 字段时返回空计划", () => {
    expect(parseExecutionPlan('{"other":1}', roles).steps).toEqual([]);
  });
});
