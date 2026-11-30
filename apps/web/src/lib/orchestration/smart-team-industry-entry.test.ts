import { describe, expect, it } from "vitest";
import { resolveIndustryTemplateProject } from "./smart-team-industry-entry";

const projects = [
  { id: "read_only", name: "只读项目" },
  { id: "manageable", name: "可管理项目" },
];
const templates = [{ id: "saas" }];

describe("一级模板菜单的行业模板建团队目标", () => {
  it("选择用户可管理的项目作为建草稿目标", async () => {
    const result = await resolveIndustryTemplateProject({
      projects, userId: "u1", templates,
      resolvePermission: async ({ projectId }) => (projectId === "manageable" ? "manage" : "read"),
    });
    expect(result).toEqual({ projectId: "manageable", projectName: "可管理项目", mayManage: true, reason: "" });
  });

  it("没有可管理项目时只允许预览并说明原因，不伪装可建团队", async () => {
    const result = await resolveIndustryTemplateProject({
      projects, userId: "u1", templates, resolvePermission: async () => "read",
    });
    expect(result.mayManage).toBe(false);
    expect(result.reason).toContain("不能建团队");
  });

  it("没有模板或没有项目时不发起权限探测，并给出明确原因", async () => {
    let calls = 0;
    const resolvePermission = async () => { calls += 1; return "manage" as const; };
    expect((await resolveIndustryTemplateProject({ projects, userId: "u1", templates: [], resolvePermission })).reason).toContain("没有可用的行业团队模板");
    expect((await resolveIndustryTemplateProject({ projects: [], userId: "u1", templates, resolvePermission })).reason).toContain("没有可访问项目");
    expect(calls).toBe(0);
  });
});
